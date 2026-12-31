import { AsyncStream } from '../../utils/async-stream.js';
import { loadClaudeSdk } from '../../utils/sdk-loader.js';
import { extractResultError, isNoConversationFoundError, normalizeSdkCompactSummary } from './message-utils.js';
import { createPreToolUseHook, normalizePermissionMode } from './permission-mode.js';
import { assertUltracodeSupported, applyNativeFlagSettings, supportsIndependentUltracode } from './ultracode.js';
import { parseTaskNotificationXml, buildTaskNotificationEvent, extractTaskNotificationXml } from './task-notification-parser.js';
import { deliverProcessEvent } from '../../utils/daemon-process-events.js';
import {
  beginRuntimeTurn,
  cleanupStaleAnonymousRuntimes as cleanupAnonymousFromRegistry,
  cleanupStaleSessionRuntimes as cleanupSessionsFromRegistry,
  clearActiveTurnRuntimeIf,
  endRuntimeTurn,
  findRuntimeForRequest,
  getAllRuntimes,
  rememberRuntime,
  promoteRuntimeToSession,
  removeRuntime,
  touchRuntime
} from './runtime-registry.js';

let cachedQueryFn = null;
const FOLLOW_UP_ACTIVITY_EVENT = 'claude_follow_up_activity';
const MAX_PENDING_INTER_TURN_EVENTS = 256;
const MAX_PENDING_INTER_TURN_BYTES = 8 * 1024 * 1024;

// Registered by persistent-query-service to avoid importing steer-service in a cycle.
let steerObserver = null;
export function setSteerObserver(fn) {
  steerObserver = typeof fn === 'function' ? fn : null;
}

import { withExecutionScope } from '../../utils/execution-scope.js';
import { claudeCliSdkOptions } from '../../utils/claude-cli-path.js';

/**
 * Emit a process-level daemon event that bypasses daemon.js's activeRequestId
 * interception.
 *
 * A process-level writer is required because daemon.js intercepts
 * process.stdout.write and wraps output with the active request's id; a plain
 * console.log here would tag the event with whatever request is currently
 * active (possibly a different session) and misdeliver it. The daemon's safe
 * writer (or _originalStdoutWrite when running without daemon.js) keeps the
 * event process-level, which Java's DaemonBridge.handleDaemonEvent routes to
 * registered listeners.
 *
 * Hoisted to module scope (out of the perpetual reader closure) so executeTurn
 * can emit task events on the in-turn path too — see emitTaskEvent.
 */
function processEventDeliveryOptions(event, sessionId, payload) {
  const epoch = payload?.runtimeSessionEpoch ?? '';
  const options = { priority: 'control' };
  if (event === FOLLOW_UP_ACTIVITY_EVENT && sessionId) {
    options.durable = true;
    options.stateKey = `${event}:${sessionId}:${epoch}`;
    options.stateValue = payload?.active === true;
    options.defaultStateValue = false;
    options.terminalStateValue = false;
  } else if (event === 'session_updated' || event === FOLLOW_UP_ACTIVITY_EVENT) {
    options.coalesceKey = `${event}:${sessionId ?? ''}:${epoch}`;
  }
  if (event === 'steer_result') {
    const steerKey = payload?.steerUuid ?? payload?.steerId;
    if (steerKey != null) options.dedupeKey = `steer_result:${sessionId ?? ''}:${epoch}:${String(steerKey)}`;
  }
  if (event === 'session_resume_expired') {
    options.dedupeKey = `session_resume_expired:${sessionId ?? ''}:${epoch}`;
  }
  return options;
}

function logProcessEventFailure(event, sessionId, result) {
  if (result?.accepted !== false || result?.reason === 'closed') return;
  const message = `[PERPETUAL_READER] Failed to deliver ${event} event for sessionId=${sessionId ?? '(none)'}: ${result?.reason || 'unknown'}\n`;
  const write = process.stderr._originalStderrWrite;
  if (typeof write === 'function') {
    try {
      write.call(process.stderr, message, 'utf8');
      return;
    } catch {
      // Fall through to the diagnostic console below.
    }
  }
  console.error(message.trimEnd());
}

function emitDaemonEvent(event, sessionId, payload = {}, deliveryOptions = {}) {
  const eventPayload = { type: 'daemon', event, sessionId, ...payload };
  const options = {
    ...processEventDeliveryOptions(event, sessionId, eventPayload),
    ...deliveryOptions,
  };
  const callerOnDropped = typeof deliveryOptions.onDropped === 'function' ? deliveryOptions.onDropped : null;
  options.onDropped = (reason) => {
    logProcessEventFailure(event, sessionId, { accepted: false, reason });
    if (!callerOnDropped) return;
    try {
      callerOnDropped(reason);
    } catch {
      // Delivery bookkeeping must never break the queue.
    }
  };
  return deliverProcessEvent(eventPayload, options);
}

/**
 * Retire a missing resume target on both startup and active-turn failures.
 * The epoch keeps a delayed event from invalidating another tab or a reopened
 * instance of the same transcript. Terminal SDK errors may keep the CLI's
 * actual load error only in stderr.
 *
 * @param {object|null} requestContext - Carries the requested session id/epoch.
 * @param {Error} error - The failure that ended the turn or the stream.
 * @param {object|null} runtime - Owning runtime, used for stderr fallback and dedup.
 * @returns {boolean} True when this runtime's resume target is gone — whether
 *   this call emitted the event or a previous one already did — so callers can
 *   retire the runtime and stop treating it as reusable.
 */
export function notifyExpiredResume(requestContext, error, runtime = null) {
  const expiredSessionId = requestContext?.requestedSessionId;
  if (!expiredSessionId) return false;
  if (runtime?.resumeExpired || error?.resumeExpiredNotified) return true;
  const missingInStderr = error?.runtimeTerminated
    && runtime?.stderrLines?.some(line => isNoConversationFoundError(line));
  if (!isNoConversationFoundError(error) && !missingInStderr) return false;

  console.log('[LIFECYCLE] resume target transcript is gone, notifying Java to clear stale sessionId='
    + expiredSessionId);
  const result = emitDaemonEvent('session_resume_expired', expiredSessionId, {
    runtimeSessionEpoch: requestContext.runtimeSessionEpoch || null,
  });
  if (result?.accepted === false) return false;
  if (runtime) runtime.resumeExpired = true;
  if (error && typeof error === 'object') error.resumeExpiredNotified = true;
  return true;
}

export function emitInterTurnEvent(runtime) {
  emitInterTurnOutput(runtime, 'session_updated');
}

/**
 * Forward a task lifecycle event to Java as a daemon event. The message is
 * either a real SDK task_* system event (settled after the turn's result, so
 * it arrives inter-turn) or a task_notification synthesized from a
 * <task-notification> XML carried by a main-session user message (recent
 * Claude Code delivers the background agent's terminal report that way
 * instead of emitting an SDK event). Both the perpetual reader (inter-turn)
 * and executeTurn (in-turn) call this so every delivery path converges on
 * window.onTaskEvent, which dedups by tool_use_id + observable fields.
 */
export function emitTaskEvent(sessionId, taskMsg, runtimeSessionEpoch = null) {
  emitDaemonEvent('task_event', sessionId, { taskEvent: taskMsg, runtimeSessionEpoch });
}

/** Java routes receipts by session ID, which can arrive after a command's terminal frame. */
export function emitSteerResult(runtime, receipt, deliveryOptions = {}) {
  const payload = { ...receipt, runtimeSessionEpoch: runtime.runtimeSessionEpoch };
  if (runtime.sessionId || !runtime.turnSink) {
    return emitDaemonEvent('steer_result', runtime.sessionId, payload, deliveryOptions);
  }
  const pending = (runtime.pendingSteerReceipts ||= []);
  const steerKey = receipt.steerUuid ?? receipt.steerId;
  if (steerKey != null && pending.some((entry) =>
    (entry?.payload?.steerUuid ?? entry?.payload?.steerId) === steerKey)) {
    return { accepted: true, queued: true, duplicate: true };
  }
  if (pending.length >= 64) {
    logProcessEventFailure('steer_result', runtime.sessionId, { accepted: false, reason: 'receipt_queue_full' });
    return { accepted: false, reason: 'receipt_queue_full' };
  }
  pending.push({ payload, deliveryOptions });
  return { accepted: true, queued: true };
}

function flushSteerReceipts(runtime) {
  if (!runtime.pendingSteerReceipts) return;
  const pending = runtime.pendingSteerReceipts;
  runtime.pendingSteerReceipts = null;
  const remaining = [];
  for (const entry of pending) {
    const payload = entry?.payload ?? entry;
    const result = emitDaemonEvent('steer_result', runtime.sessionId, payload, entry?.deliveryOptions ?? {});
    if (result?.accepted === false) remaining.push(entry);
  }
  if (remaining.length) runtime.pendingSteerReceipts = remaining;
}

/** Deliver follow-up events in transcript order, independently of the daemon request ID. */
function pendingInterTurnBytes(event, details) {
  try {
    return Buffer.byteLength(JSON.stringify({ event, details }), 'utf8');
  } catch {
    return 0;
  }
}

function enqueuePendingInterTurnEvent(runtime, event, details) {
  const pending = (runtime.pendingInterTurnEvents ||= []);
  const entry = { event, details, bytes: pendingInterTurnBytes(event, details) };
  if (entry.bytes > MAX_PENDING_INTER_TURN_BYTES) return false;
  pending.push(entry);
  let bytes = (runtime.pendingInterTurnBytes ?? 0) + entry.bytes;
  while (pending.length > MAX_PENDING_INTER_TURN_EVENTS || bytes > MAX_PENDING_INTER_TURN_BYTES) {
    let dropIndex = -1;
    for (let index = 0; index < pending.length - 1; index += 1) {
      if (pending[index].event !== FOLLOW_UP_ACTIVITY_EVENT) {
        dropIndex = index;
        break;
      }
    }
    if (dropIndex < 0 && pending.length > 1) dropIndex = 0;
    if (dropIndex < 0) break;
    const [removed] = pending.splice(dropIndex, 1);
    bytes = Math.max(0, bytes - (removed.bytes ?? 0));
  }
  runtime.pendingInterTurnBytes = bytes;
  return true;
}

function emitInterTurnOutput(runtime, event, payload = {}) {
  const details = { ...payload, runtimeSessionEpoch: runtime.runtimeSessionEpoch };
  const pending = runtime.pendingInterTurnEvents;
  // The composer needs the start before the foreground stream releases it.
  // Bodies and terminals wait for the foreground output to finish so Java can
  // append them after the reply. Keep the same order if the session is still anonymous.
  const startsActivity = event === FOLLOW_UP_ACTIVITY_EVENT && payload.active;
  const bufferAnonymousActivity = !runtime.sessionId && event === FOLLOW_UP_ACTIVITY_EVENT;
  if (pending?.length || bufferAnonymousActivity
      || (runtime.turnSink?.resultQueued && !(startsActivity && runtime.sessionId))) {
    return enqueuePendingInterTurnEvent(runtime, event, details)
      ? { accepted: true, queued: true, buffered: true }
      : { accepted: false, reason: 'inter_turn_queue_full' };
  } else if (runtime.sessionId) {
    return emitDaemonEvent(event, runtime.sessionId, details);
  }
  return { accepted: true, queued: false, discarded: true };
}

/** Release buffered follow-up output after the foreground send's terminal markers. */
export function finishForegroundTurn(runtime) {
  runtime.turnSink = null;
  // A failed or stalled turn can end without init. Preserve its terminal
  // events without attributing them to a session published by a later turn.
  flushSteerReceipts(runtime);
  const pending = runtime.pendingInterTurnEvents;
  runtime.pendingInterTurnEvents = null;
  runtime.pendingInterTurnBytes = 0;
  runtime.followUpActivityBuffered = null;
  if (!runtime.sessionId || !pending) return;
  for (const { event, details } of pending) {
    const result = emitDaemonEvent(event, runtime.sessionId, details);
    if (event === FOLLOW_UP_ACTIVITY_EVENT) {
      runtime.followUpActivityDelivered = result?.accepted === false ? null : details.active;
    }
  }
}

// An assistant stop_reason describes one reply. Only the runtime's result
// (or disposal) establishes that a follow-up has released the CLI.
function setFollowUpActivity(runtime, active) {
  const current = Boolean(runtime.followUpActive);
  const delivered = runtime.followUpActivityDelivered === undefined
    ? false
    : runtime.followUpActivityDelivered;
  const buffered = runtime.followUpActivityBuffered ?? null;
  if (current === active && (delivered === active || buffered === active)) return;
  runtime.followUpActive = active;
  const result = emitInterTurnOutput(runtime, FOLLOW_UP_ACTIVITY_EVENT, { active });
  if (result?.accepted === false) {
    runtime.followUpActivityDelivered = null;
    runtime.followUpActivityBuffered = null;
    return;
  }
  runtime.followUpActivityDelivered = result?.buffered ? null : active;
  runtime.followUpActivityBuffered = result?.buffered ? active : null;
}

/**
 * True when a user message carries at least one tool_result block.
 *
 * Inter-turn tool results must reach the frontend: the assistant's tool_use
 * block already rendered as a card, and without the matching tool_result the
 * frontend cannot settle it (findToolResult stays null) until a JSONL reload.
 */
function hasToolResultContent(msg) {
  const content = msg?.message?.content ?? msg?.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => block && typeof block === 'object' && block.type === 'tool_result');
}

/**
 * TurnSink: A simple queue/channel for passing messages from the perpetual reader to executeTurn.
 * Used to coordinate message flow during active turns.
 *
 * The turnSink acts as a bridge between the perpetual reader (which owns runtime.query.next())
 * and executeTurn (which processes messages). This design ensures:
 * 1. Only one consumer (perpetual reader) calls query.next(), preventing buffering issues
 * 2. executeTurn receives messages via a simple queue without blocking the reader
 * 3. Clean separation between in-turn and inter-turn message routing
 */
export function createTurnSink() {
  const queue = [];
  const waiters = []; // FIFO queue of pending take() resolvers
  let failed = false;
  let failureError = null;

  return {
    resultQueued: false,

    /**
     * Push a message into the sink (called by perpetual reader during active turn).
     * Hands the message to the oldest pending take() if any, otherwise queues it.
     */
    push(msg) {
      if (failed) return; // Ignore pushes after failure
      const waiter = waiters.shift();
      if (waiter) {
        waiter.resolve({ value: msg, done: false });
      } else {
        queue.push(msg);
      }
    },

    /**
     * Take the next message from the sink (called by executeTurn).
     * Returns a promise that resolves to { value, done }.
     * If no messages are queued, waits for the next push. Concurrent takers are
     * served in FIFO order so none are ever orphaned.
     */
    async take() {
      if (failed) {
        throw failureError;
      }
      if (queue.length > 0) {
        return { value: queue.shift(), done: false };
      }
      // Wait for next push
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },

    /**
     * Signal that the stream has failed or completed.
     * Idempotent: the first error wins, and every pending take() is rejected
     * once so none hang. After failure, take() throws synchronously, so no new
     * waiter can be enqueued.
     */
    fail(error) {
      if (failed) return; // Keep the first failure reason
      failed = true;
      failureError = error;
      while (waiters.length > 0) {
        waiters.shift().reject(error);
      }
    }
  };
}

export function buildRuntimeSignature(options, systemPromptAppend, streamingEnabled, runtimeSessionEpoch, modelId, supplierRevision) {
  const material = {
    // Inside the JSON so canUpdateRuntimeSignature can still parse and compare it.
    ...(supplierRevision ? { supplierRevision } : {}),
    cwd: options.cwd || '',
    additionalDirectories: options.additionalDirectories || [],
    systemPromptAppend: systemPromptAppend || '',
    streamingEnabled: !!streamingEnabled,
    runtimeSessionEpoch: runtimeSessionEpoch || '',
    model: options.model || '',
    effort: options.effort || '',
    // The [1m] suffix selects the 1M context window. The CLI subprocess locks
    // the window in at spawn from its environment, and setModel() cannot change
    // it afterwards (see shouldRecreateRuntimeForModel) — so toggling [1m] must
    // change the signature and rebuild the runtime instead of reusing it.
    contextWindow1M: (modelId || '').includes('[1m]'),
    // bypassPermissions (Full Auto) requires allowDangerouslySkipPermissions,
    // which the SDK passes as a process-launch argv flag — it is frozen at spawn
    // and setPermissionMode() (a runtime control request) cannot add it to a
    // live subprocess. So a runtime spawned in another mode cannot enter Full Auto
    // without being recreated. Put the bypass state in the signature so entering/leaving
    // Full Auto rebuilds the runtime with the correct launch flag. The other modes
    // (default/plan/acceptEdits/auto) need no launch flag and keep applying live via
    // setPermissionMode, so they intentionally do NOT change the signature.
    bypassPermissions: options.permissionMode === 'bypassPermissions',
    settingSources: options.settingSources || []
  };
  return JSON.stringify(material);
}

/**
 * Apply a permission mode while preserving runtime state when the SDK rejects it.
 * Full Auto transitions mark the runtime for rebuild because the bypass flag is spawn-time only.
 * @param {object} runtime
 * @param {string} targetPermissionMode
 * @param {{ signal?: AbortSignal, scope?: string, confirm: () => boolean }} [approval]
 * @returns {Promise<boolean>}
 */
export async function applyPermissionModeToRuntime(runtime, targetPermissionMode, approval) {
  if (!runtime || runtime.closed || runtime.permissionModeUncertain) return false;
  const target = normalizePermissionMode(targetPermissionMode);
  const sequence = (runtime.permissionModeTransitionSequence || 0) + 1;
  runtime.permissionModeTransitionSequence = sequence;
  const latest = () => runtime.permissionModeTransitionSequence === sequence;
  const state = runtime.permissionModeState;
  const valid = () => runtime.currentPermissionMode === 'plan' && !approval.signal?.aborted
    && approval.scope === state.executionScope && latest();
  const previous = runtime.permissionModeTransitionPromise || Promise.resolve();
  const transition = previous.then(async () => {
    if (runtime.closed || runtime.permissionModeUncertain || (approval && !valid())) return false;
    const original = runtime.currentPermissionMode;
    const rebuild = (target === 'bypassPermissions') !== (original === 'bypassPermissions');
    const liveChange = target !== original && !rebuild && typeof runtime.query?.setPermissionMode === 'function';
    if (liveChange) {
      try {
        await runtime.query.setPermissionMode(target);
      } catch {
        if (!runtime.closed && latest()) state.value = original;
        return false;
      }
    }
    if (runtime.closed) return false;
    // Confirm in the same queue slot as the SDK change. If a newer selection
    // owns the queue, record the actual SDK mode for its comparison below.
    const accepted = !approval || (valid() && approval.confirm());
    if (!accepted && latest()) {
      if (liveChange) {
        try {
          await runtime.query.setPermissionMode(original);
        } catch {
          // Keep local policy conservative and retire the uncertain SDK peer.
          runtime.permissionModeUncertain = true;
        }
      }
      return false;
    }
    if (rebuild && !accepted) return false;
    if (rebuild) runtime.runtimeSignature = '__rebuild-pending-bypass-change__';
    runtime.currentPermissionMode = target;
    state.value = target;
    return accepted && latest();
  });
  runtime.permissionModeTransitionPromise = transition.catch(() => false);
  return transition;
}

async function ensureQueryFn() {
  if (cachedQueryFn) return cachedQueryFn;
  const sdk = await loadClaudeSdk();
  const queryFn = sdk?.query;
  if (typeof queryFn !== 'function') {
    throw new Error('Claude SDK query function not available. Please reinstall dependencies.');
  }
  cachedQueryFn = queryFn;
  return cachedQueryFn;
}

export function setCachedQueryFn(queryFn) {
  cachedQueryFn = queryFn;
}

export function resetCachedQueryFn() {
  cachedQueryFn = null;
}

export function registerRuntimeSession(runtime, sessionId, callbacks) {
  if (runtime.closed) {
    // A short-lived CLI can exit before executeTurn consumes init and result.
    // Publish the ID for buffered output without reviving the retired query.
    runtime.sessionId = sessionId;
  } else {
    promoteRuntimeToSession(runtime, sessionId, callbacks);
    for (const event of runtime.pendingTaskEvents || []) {
      emitTaskEvent(sessionId, event, runtime.runtimeSessionEpoch);
    }
  }
  runtime.pendingTaskEvents = [];
  flushSteerReceipts(runtime);
  const pending = runtime.pendingInterTurnEvents;
  const first = pending?.[0];
  if (first?.event === FOLLOW_UP_ACTIVITY_EVENT && first.details.active) {
    const result = emitDaemonEvent(first.event, sessionId, first.details);
    pending.shift();
    runtime.pendingInterTurnBytes = Math.max(0,
      (runtime.pendingInterTurnBytes ?? 0) - (first.bytes ?? 0));
    const remainingActivity = pending.find(entry => entry.event === FOLLOW_UP_ACTIVITY_EVENT);
    runtime.followUpActivityBuffered = remainingActivity
      ? remainingActivity.details.active === true
      : null;
    if (result?.accepted !== false) runtime.followUpActivityDelivered = true;
    else runtime.followUpActivityDelivered = null;
  }
}

export async function disposeRuntime(runtime, callbacks) {
  if (runtime?.disposePromise) return runtime.disposePromise;
  if (!runtime || runtime.closed) return;
  console.log('[LIFECYCLE] disposeRuntime sessionId=' + (runtime.sessionId || '(new)')
    + ' epoch=' + (runtime.runtimeSessionEpoch || '(none)')
    + ' signature=' + (runtime.runtimeSignature || '(none)'));
  runtime.closed = true;
  runtime.activeTurnCount = 0;

  if (runtime.sessionId && (runtime.hasBackgroundTaskSnapshot || (runtime.backgroundTaskIds?.size || 0) > 0)) {
    emitTaskEvent(runtime.sessionId, {
      type: 'system', subtype: 'background_tasks_changed', tasks: [], session_id: runtime.sessionId,
      ...(!runtime.hasBackgroundTaskSnapshot ? { source: 'legacy' } : {}),
    }, runtime.runtimeSessionEpoch);
  }
  runtime.backgroundTaskIds?.clear();

  try {
    runtime.inputStream.done();
  } catch (err) {
    console.error('[LIFECYCLE] inputStream.done() failed:', err?.message || err);
  }

  runtime.disposePromise = (async () => {
    try {
      await runtime.query?.close?.();
    } catch (err) {
      // Best-effort cleanup callers keep their existing behavior. A Stop caller
      // must inspect this evidence before acknowledging native cancellation.
      runtime.closeError = err;
      console.error('[LIFECYCLE] query.close() failed:', err?.message || err);
    } finally {
      runtime.disposeSettled = true;
      removeRuntime(runtime, callbacks?.removeSession);
      clearActiveTurnRuntimeIf(runtime);
      // The composer releases queued input on this event. Keep it waiting
      // until acquisition can safely create a replacement for this runtime.
      setFollowUpActivity(runtime, false);
    }
  })();
  return runtime.disposePromise;
}

/**
 * Query options for a runtime: the request's options plus the handler that
 * collects the CLI's stderr into runtime.stderrLines (expired-resume recovery
 * reads it). The SDK calls the `stderr` option only from its own spawn, so a
 * launcher started by a custom spawner (Windows .cmd/.bat) gets the same
 * handler passed to that spawner.
 */
export function buildRuntimeQueryOptions(runtime, baseOptions, claudeCliTestHooks = {}) {
  const stderr = (data) => {
    try {
      const text = (data ?? '').toString().trim();
      if (!text) return;
      runtime.stderrLines.push(text);
      if (runtime.stderrLines.length > 200) {
        runtime.stderrLines.shift();
      }
      console.error(`[SDK-STDERR] ${text}`);
    } catch (_) {
    }
  };
  const options = { ...baseOptions, stderr };
  if (baseOptions.pathToClaudeCodeExecutable) {
    Object.assign(options, claudeCliSdkOptions(baseOptions.pathToClaudeCodeExecutable, { ...claudeCliTestHooks, stderr }));
  }
  return options;
}

async function createRuntime(requestContext, callbacks) {
  const queryFn = await ensureQueryFn();
  const initialPermissionMode = normalizePermissionMode(requestContext.permissionMode);

  const runtime = {
    closed: false,
    sessionId: requestContext.requestedSessionId || null,
    runtimeSessionEpoch: requestContext.runtimeSessionEpoch || null,
    runtimeSignature: requestContext.runtimeSignature,
    // Which settings this runtime's CLI loaded at spawn. The /context fast path compares it
    // with the request's trust because it reuses runtimes without building a signature.
    settingSources: [...(requestContext.options?.settingSources || [])],
    currentModel: requestContext.sdkModelName || null,
    modelId: requestContext.modelId || null, // Original model ID, may contain [1m] suffix
    currentResolvedModel: requestContext.resolvedModelId || null,
    currentPermissionMode: initialPermissionMode,
    permissionModeState: { value: initialPermissionMode },
    currentMaxThinkingTokens: requestContext.maxThinkingTokens ?? null,
    currentUltracode: requestContext.options?.settings?.ultracode,
    currentEffort: requestContext.options?.effort ?? null,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    activeTurnCount: 0,
    // CLI turn accounting for the quiescence gate — see waitForReaderQuiescent.
    // cliTurnInFlight: a run whose output we have seen but whose closing result
    // has not. readerProgress: ticks per message the perpetual reader routes.
    cliTurnInFlight: false,
    readerProgress: 0,
    // Steer bookkeeping. pendingSteers maps CLI uuid -> pending steer record;
    // steerWindowOpen gates injection to the active foreground turn.
    // (settledSteerUuids is created lazily by steer-service.ensureSteerMaps.)
    pendingSteers: new Map(),
    // UUIDs whose separate CLI results must drain before opening another sink.
    followUpSteers: new Map(),
    steerWindowOpen: false,
    // Async Agent/Task sidechains may continue after the foreground result.
    // The idle reaper must wait for their terminal notifications.
    backgroundTaskIds: new Set(),
    stderrLines: [],
    query: null,
    inputStream: new AsyncStream(),
    lastEmittedSessionId: null,
    titleGenerationAttempted: false,
    // Why the runtime's stream died (reader error, EOF, or a missing resume
    // target). executeTurn / waitForReaderQuiescent / assertRuntimeOwnership
    // surface it instead of a generic "Runtime is closed", so the user sees
    // the CLI's real failure. resumeExpired dedups the
    // session_resume_expired event once per runtime — see notifyExpiredResume.
    terminalError: null,
    resumeExpired: false
  };

  const options = buildRuntimeQueryOptions(runtime, requestContext.options);

  const originalCanUseTool = options.canUseTool;
  if (typeof originalCanUseTool === 'function') {
    options.canUseTool = (...args) => withExecutionScope(runtime.permissionModeState.executionScope,
      () => originalCanUseTool(...args));
  }
  const preToolUse = createPreToolUseHook(runtime.permissionModeState, options.cwd, async (mode, approval) => {
    const applied = await applyPermissionModeToRuntime(runtime, mode, approval);
    if (!applied) {
      console.warn('[LIFECYCLE] hook permission change failed or was superseded:', mode);
    }
    return applied;
  });

  options.hooks = {
    ...(options.hooks || {}),
    PreToolUse: [{
      hooks: [(...args) => withExecutionScope(runtime.permissionModeState.executionScope, () => preToolUse(...args))]
    }]
  };

  runtime.query = queryFn({
    prompt: runtime.inputStream,
    options
  });

  rememberRuntime(runtime, requestContext, callbacks?.registerActiveQueryResult);

  console.log('[LIFECYCLE] createRuntime sessionId=' + (runtime.sessionId || '(new)')
    + ' epoch=' + (runtime.runtimeSessionEpoch || '(none)')
    + ' signature=' + runtime.runtimeSignature);

  // Start the perpetual reader for this runtime
  // The reader will continuously consume runtime.query.next() for the runtime's lifetime
  startPerpetualReader(runtime, callbacks);

  if (runtime.currentUltracode === true) {
    try {
      await assertUltracodeSupported(runtime.query, options);
      // Exercise the native control path before accepting any user input: an
      // unavailable workflow/model policy must not silently become a normal turn.
      await applyNativeFlagSettings(runtime.query, { ultracode: true });
    } catch (error) {
      await disposeRuntime(runtime, callbacks);
      throw error;
    }
  }

  return runtime;
}

/**
 * A refused cancel means the CLI took the steer as its next turn, which
 * announces itself within milliseconds. A reservation that never starts must
 * not hold every later send.
 */
export const UNSTARTED_STEER_GRACE_MS = 30_000;

function releaseUnstartedFollowUpSteers(runtime) {
  for (const [uuid, record] of runtime.followUpSteers ?? []) {
    if (record?.started || Date.now() - (record?.reservedAt ?? 0) < UNSTARTED_STEER_GRACE_MS) continue;
    runtime.followUpSteers.delete(uuid);
    console.warn('[LIFECYCLE] steer ' + uuid + ' never started after its cancel was refused; releasing the next send');
  }
}

/**
 * Wait until the perpetual reader has drained the SDK pipe and parked on
 * query.next() with no CLI run in flight. Called by executeTurn BEFORE it opens
 * the turn sink and enqueues the user message, so anything still buffered in the
 * pipe is prior-turn tail (e.g. a still-in-flight background run_in_background,
 * #1305) and routes inter-turn instead of into the new turn's sink — where its
 * output, and worse its closing result, would be misattributed and seed the
 * sticky "answered my previous message" / one-behind shift (#1410).
 *
 * Quiescence = a full macrotask with no reader progress (the reader is parked on
 * a pending query.next()), no CLI output in flight and no reserved steer
 * results. An idle pipe therefore
 * returns after one macrotask — the CLI would queue our send behind an in-flight
 * run anyway, so this adds no latency on the common path; it only aligns the
 * daemon's accounting with the CLI's actual order. Resolves on quiescence, on
 * dispose (runtime.closed is checked each tick so abort stays responsive and the
 * turn fails fast), or a loud 120s protocol-anomaly backstop so a stuck CLI
 * cannot wedge the daemon silently. A steer running as its own turn is not an
 * anomaly: it holds the gate until its result.
 */
export async function waitForReaderQuiescent(runtime) {
  if (!runtime || runtime.closed) {
    throw runtime?.abortRequested ? new Error('Turn aborted')
      : runtime?.terminalError || new Error('Runtime closed while waiting for the CLI to become quiet');
  }
  const deadline = Date.now() + 120_000;
  let lastProgress = runtime.readerProgress || 0;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, runtime.followUpSteers?.size ? 10 : 0));
    if (runtime.closed) {
      throw runtime.abortRequested ? new Error('Turn aborted')
        : runtime.terminalError || new Error('Runtime closed while waiting for the CLI to become quiet');
    }
    releaseUnstartedFollowUpSteers(runtime);
    // Normalize: readerProgress is undefined until the reader processes its
    // first message, and undefined !== 0 would otherwise read as perpetual
    // progress and wedge the gate on a fresh/parked reader.
    const progress = runtime.readerProgress || 0;
    const progressed = progress !== lastProgress;
    lastProgress = progress;
    if (!progressed && !runtime.cliTurnInFlight && !runtime.followUpSteers?.size) {
      return;
    }
    // A steer running as its own turn holds the gate until its result: opening
    // a sink earlier would close this question with that answer. The CLI queues
    // this send behind it anyway, and Stop still ends the wait.
    if (Date.now() > deadline && !runtime.followUpSteers?.size) {
      console.warn('[LIFECYCLE] waitForReaderQuiescent timed out after 120s'
        + ' (protocol anomaly; proceeding) cliTurnInFlight=' + !!runtime.cliTurnInFlight);
      return;
    }
  }
}

/**
 * Track asynchronous Agent/Task work that can outlive the foreground turn.
 * Claude versions expose this either through task_* system events or through
 * a task-notification XML message, so support both representations.
 */
export function updateBackgroundTaskState(runtime, msg, taskNotificationXml = extractTaskNotificationXml(msg)) {
  if (!runtime || !msg) return;
  if (!(runtime.backgroundTaskIds instanceof Set)) {
    runtime.backgroundTaskIds = new Set();
  }

  if (msg.type === 'system' && msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
    // Native level snapshots are authoritative and ordered independently of
    // task_* edges. Once available, do not re-add tasks from a late bookend.
    runtime.hasBackgroundTaskSnapshot = true;
    runtime.backgroundTaskIds = new Set(msg.tasks.filter(task => !task.ambient).map(task => task.task_id).filter(Boolean));
    runtime.legacyTaskDescriptions?.clear();
    runtime.legacyTaskAliases?.clear();
    return;
  }
  if (runtime.hasBackgroundTaskSnapshot) return;

  // Older CLIs expose only edges. Present those known tasks with the same Stop
  // affordance, without claiming their set is an authoritative native snapshot
  // (in particular, it must not disable the six-hour legacy backstop).
  const descriptions = runtime.legacyTaskDescriptions ||= new Map();
  const aliases = runtime.legacyTaskAliases ||= new Map();
  let changed = false;
  const add = (id, description, taskId) => {
    if (!id) return;
    id = aliases.get(id) || id;
    if (taskId && taskId !== id) {
      aliases.set(taskId, id);
      if (runtime.backgroundTaskIds.delete(taskId)) changed = true;
      descriptions.delete(taskId);
    }
    if (!runtime.backgroundTaskIds.has(id)) changed = true;
    runtime.backgroundTaskIds.add(id);
    if (typeof description === 'string' && description.trim() && descriptions.get(id) !== description.trim()) {
      descriptions.set(id, description.trim());
      changed = true;
    }
  };
  const remove = id => {
    if (!id) return;
    const canonical = aliases.get(id) || id;
    if (runtime.backgroundTaskIds.delete(canonical)) changed = true;
    descriptions.delete(canonical);
    for (const [alias, task] of aliases) if (task === canonical) aliases.delete(alias);
  };

  const content = msg?.message?.content ?? msg?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type !== 'tool_use' || block?.input?.run_in_background !== true) continue;
      const taskId = block.id || block.tool_use_id;
      add(taskId, block.input.description || block.input.command || block.name);
    }
  }

  if (msg?.type === 'system' && typeof msg.subtype === 'string') {
    const taskId = msg.tool_use_id || msg.task_id;
    if ((msg.subtype === 'task_started' || msg.subtype === 'task_progress') && taskId) {
      add(taskId, msg.description, msg.task_id);
    } else if (msg.subtype === 'task_notification') {
      remove(msg.tool_use_id);
      remove(msg.task_id);
    }
  }

  if (taskNotificationXml !== null) {
    const parsed = parseTaskNotificationXml(taskNotificationXml);
    remove(parsed?.toolUseId);
    remove(parsed?.taskId);
  }
  if (!changed) return;
  return {
    type: 'system', subtype: 'background_tasks_changed', source: 'legacy',
    session_id: runtime.sessionId,
    tasks: [...runtime.backgroundTaskIds].map(task_id => ({
      task_id, task_type: 'legacy_task', description: descriptions.get(task_id) || task_id,
    })),
  };
}

/**
 * Start the perpetual reader for a runtime.
 * The reader continuously consumes runtime.query.next() for the runtime's lifetime,
 * routing messages to either the active turn (via turnSink) or inter-turn handling.
 *
 * This is the single source of truth for consuming the SDK query iterator.
 * executeTurn() no longer calls query.next() directly - it receives messages via turnSink.
 *
 * Exported for testing; returns the reader loop promise.
 */
export function startPerpetualReader(runtime, callbacks) {
  // emitDaemonEvent / emitInterTurnEvent / emitTaskEvent are defined at module
  // scope above so executeTurn can share the in-turn task-event emission path.
  // See those definitions for the bypass-activeRequestId rationale.

  const resumeContext = {
    requestedSessionId: runtime.sessionId,
    runtimeSessionEpoch: runtime.runtimeSessionEpoch,
  };
  const failOpenSink = (error) => {
    // Once queued, the native result owns the foreground outcome even if the
    // SDK iterator immediately fails while the consumer is still catching up.
    const sink = runtime.turnSink;
    if (sink && !sink.resultQueued) sink.fail(error);
    else if (!sink && !runtime.abortRequested) notifyExpiredResume(resumeContext, error, runtime);
  };

  // Start the perpetual reader loop; return the promise so callers (and tests)
  // can await its completion.
  return (async () => {
    console.log('[PERPETUAL_READER] Starting for sessionId=' + (runtime.sessionId || '(new)'));

    try {
      while (!runtime.closed) {
        let next;

        try {
          next = await runtime.query.next();
        } catch (error) {
          console.error('[PERPETUAL_READER] query.next() error:', error?.message || error);
          const terminalError = runtime.terminalError || (error instanceof Error ? error : new Error(String(error)));
          terminalError.runtimeTerminated = true;
          runtime.terminalError = terminalError;
          failOpenSink(terminalError);
          break; // Exit loop on error
        }

        // Disposal can finish while next() is pending. Its terminal task
        // snapshot must not be followed by buffered output from the old query.
        // A turn still waiting on this reader (e.g. after a stuck-runtime reap)
        // must end here, or executeTurn blocks the daemon command queue forever.
        if (runtime.closed) {
          failOpenSink(runtime.terminalError
            || Object.assign(new Error('Claude runtime was closed'), { runtimeTerminated: true }));
          break;
        }

        // Check for iterator completion
        if (next.done) {
          console.log('[PERPETUAL_READER] Iterator completed (done: true)');
          const terminalError = runtime.terminalError || Object.assign(new Error('stream ended'), { runtimeTerminated: true });
          runtime.terminalError = terminalError;
          failOpenSink(terminalError);
          break; // Exit loop
        }

        const msg = normalizeSdkCompactSummary(next.value);
        const taskNotificationXml = extractTaskNotificationXml(msg);

        // The CLI can exit before executeTurn consumes its queued error result.
        // Save the resume failure before routing so EOF cannot replace its cause.
        if (msg?.type === 'result' && msg.is_error && !msg.parent_tool_use_id && msg.origin?.kind !== 'task-notification') {
          const resultError = new Error(extractResultError(msg));
          if (isNoConversationFoundError(resultError)) {
            runtime.terminalError = Object.assign(resultError, { runtimeTerminated: true });
          }
        }

        // Keep the runtime's idle timer fresh while it actively produces output.
        // Refresh the idle clock for every in-turn and inter-turn message. The reaper
        // also checks active turns, CLI activity, and tracked background tasks, so a
        // long-running sidechain is not terminated between progress notifications.
        touchRuntime(runtime);
        const legacySnapshot = updateBackgroundTaskState(runtime, msg, taskNotificationXml);
        if (legacySnapshot) {
          if (runtime.sessionId) emitTaskEvent(runtime.sessionId, legacySnapshot, runtime.runtimeSessionEpoch);
          else (runtime.pendingTaskEvents ||= []).push(legacySnapshot);
        }

        const turnSink = runtime.turnSink?.resultQueued ? null : runtime.turnSink;
        const mainSession = !msg?.parent_tool_use_id;
        const mainResult = mainSession && msg?.type === 'result';
        const closesForeground = mainResult && msg.origin?.kind !== 'task-notification';
        const assistantOutput = msg?.type === 'assistant'
          || (msg?.type === 'stream_event' && msg.event && msg.event.type !== 'message_stop');
        const liveUserOutput = msg?.type === 'user' && !msg.isReplay && taskNotificationXml === null;

        // CLI turn accounting for executeTurn's quiescence gate. Substantive
        // output (assistant / user / stream_event) means a CLI run is in flight;
        // its closing result clears it (output always precedes its result on the
        // pipe). system and other control messages leave the flag untouched, so
        // prewarmed/idle runtimes stay quiet. This lets a new user turn wait for
        // a still-in-flight run (e.g. a run_in_background completion, #1305)
        // instead of absorbing its output — and worse, its result — which is the
        // sticky "answered my previous message" / one-behind shift (#1410).
        if (mainResult && (!turnSink || closesForeground)) {
          runtime.cliTurnInFlight = false;
        } else if (mainSession && (assistantOutput || liveUserOutput)) {
          runtime.cliTurnInFlight = true;
          if (!turnSink && !runtime.abortRequested && assistantOutput) {
            setFollowUpActivity(runtime, true);
          }
        }
        // readerProgress ticks once per processed message so waitForReaderQuiescent
        // can tell a parked reader (no progress across a macrotask) from one still
        // draining the pipe.
        runtime.readerProgress = (runtime.readerProgress || 0) + 1;

        // Lifecycle frames must not sit behind a foreground result in turnSink:
        // executeTurn stops at that result and discards its remaining queue.
        // Use one process-level route in both phases so replace-set snapshots
        // cannot be lost or replayed out of order by a second delivery path.
        if (msg?.type === 'system' && typeof msg.subtype === 'string'
            && (msg.subtype.startsWith('task_') || msg.subtype === 'background_tasks_changed')) {
          if (runtime.sessionId) {
            emitTaskEvent(runtime.sessionId, msg, runtime.runtimeSessionEpoch);
          } else {
            // system/init can still be queued ahead of us. Flush only after
            // executeTurn publishes SESSION_ID, so Java can route this event.
            (runtime.pendingTaskEvents ||= []).push(msg);
          }
          continue;
        }

        // The reader can pass the result before executeTurn consumes a queued
        // start. Observe both phases here so later frames cannot win that race.
        if (mainSession && steerObserver?.(runtime, msg, !!turnSink)) continue;
        if (!turnSink && mainSession && !runtime.abortRequested && msg?.type === 'command_lifecycle'
            && msg.state === 'started' && runtime.followUpSteers?.has(msg.command_uuid)) {
          setFollowUpActivity(runtime, true);
        }

        // Dual-mode routing: check if we're in an active turn or inter-turn period
        if (turnSink) {
          // The reader can drain the next follow-up before executeTurn resumes
          // from take(). Stop routing to this sink as soon as its result is queued.
          turnSink.resultQueued = closesForeground;
          turnSink.push(msg);
        } else {
          if (mainResult) {
            // Resume validation can finish before executeTurn opens its sink.
            // Preserve that failure instead of disguising it as a history update.
            if (runtime.terminalError && notifyExpiredResume(resumeContext, runtime.terminalError, runtime)) {
              break;
            }
            if (runtime.sessionId) {
              console.log('[PERPETUAL_READER] Inter-turn result detected, emitting session_updated for sessionId=' + runtime.sessionId);
            }
            emitInterTurnEvent(runtime);
            // Only confirmed starts own the composer. An unresolved cancel
            // still guards the next sink, but must not leave the UI busy.
            const steerRunning = runtime.followUpSteers?.size
              && [...runtime.followUpSteers.keys()].some(uuid => runtime.settledSteerUuids?.has(uuid));
            if (!runtime.abortRequested && !steerRunning) setFollowUpActivity(runtime, false);
          }
          // Recent Claude Code terminates a background Agent by injecting a
          // <task-notification> XML into the main session, not as an SDK
          // task_notification event. The XML arrives as either a plain user
          // message (content) or a queued_command attachment (prompt); both are
          // recognized by extractTaskNotificationXml. It carries the agent's
          // full <result> report; inter-turn it is otherwise silently consumed
          // (the frontend only sees it after a reload). Parse the XML and
          // synthesize the task_notification event the SDK no longer emits, so
          // window.onTaskEvent can surface the report without waiting for a
          // reload. (The frontend also recovers these from history on its own —
          // see collectTaskEventsFromMessages — so this is the live fast-path.)
          if (taskNotificationXml !== null) {
            // This report settles one worker. The main-session reply it can
            // trigger has its own stream and result.
            if (runtime.sessionId) {
              const parsed = parseTaskNotificationXml(taskNotificationXml);
              const event = buildTaskNotificationEvent(parsed);
              if (event) {
                console.log('[PERPETUAL_READER] Inter-turn task-notification message for sessionId=' + runtime.sessionId + ', toolUseId=' + parsed.toolUseId + ', status=' + event.status);
                emitTaskEvent(runtime.sessionId, event, runtime.runtimeSessionEpoch);
              } else {
                console.log('[PERPETUAL_READER] Inter-turn task-notification message could not be parsed (no tool_use_id or non-terminal status), consuming silently');
              }
            } else {
              console.log('[PERPETUAL_READER] Inter-turn task-notification message for anonymous runtime, consuming silently');
            }
          }
          // A background follow-up turn's rows are the ones the user must
          // actually see. They are persisted to JSONL, but the reload path that
          // normally recovers them is best-effort (DeferredReload stream-end
          // races, fan-out last answers), so forward them live as
          // inter_turn_message daemon events, mirroring emitTaskEvent's
          // delivery.
          //
          // Two shapes are forwarded:
          //  - assistant bodies (the AI's analysis of a completed task);
          //  - user rows carrying tool_result blocks, so the tool card the
          //    assistant opened can settle without waiting for a reload.
          // Sidechain rows (non-null parent_tool_use_id) stay excluded — their
          // transcript loads separately via onSubagentHistoryLoaded. The
          // task-notification XML carrier handled above is a user message with
          // no tool_result, so it can never reach this branch twice.
          const interTurnAssistant = msg?.type === 'assistant' && mainSession;
          const interTurnToolResult = liveUserOutput && mainSession && hasToolResultContent(msg);
          if (interTurnAssistant || interTurnToolResult) {
            emitInterTurnOutput(runtime, 'inter_turn_message', { message: msg });
          }
          // For other message types during inter-turn, we silently consume
          // (they've already been persisted to JSONL by the CLI)
        }
      }
    } catch (error) {
      console.error('[PERPETUAL_READER] Unexpected error in reader loop:', error);
      failOpenSink(error);
    } finally {
      console.log('[PERPETUAL_READER] Exiting for sessionId=' + (runtime.sessionId || '(new)'));
      // The reader only exits on a terminal condition (query error, stream end,
      // or runtime closed) — never after a normal turn, where it blocks on the
      // next query.next() instead. If the runtime is still live here, the SDK
      // stream ended out-of-band (e.g. the subprocess died while idle between
      // turns). Evict it so the next request builds a fresh runtime rather than
      // reusing this one, whose dead reader would hang executeTurn's
      // turnSink.take() forever. disposeRuntime() is idempotent, so this is safe
      // even when the active-turn error path disposes the runtime too.
      if (!runtime.closed) {
        try {
          await disposeRuntime(runtime, callbacks);
        } catch (err) {
          console.error('[PERPETUAL_READER] dispose on exit failed:', err?.message || err);
        }
      }
    }
  })();
}

async function applyDynamicControls(runtime, requestContext) {
  if (!runtime || runtime.closed) return;

  const targetEffort = requestContext.reasoningEffort ?? requestContext.options?.effort ?? null;
  const effortChanged = (runtime.currentEffort ?? null) !== targetEffort;
  const targetModel = requestContext.sdkModelName || null;
  const targetResolvedModel = requestContext.resolvedModelId || null;
  const modelChanged = runtime.currentModel !== targetModel || runtime.currentResolvedModel !== targetResolvedModel;
  const settingsUncertain = runtime.nativeSettingsUncertain === true;
  const ultracodeChanged = typeof requestContext.ultracode === 'boolean'
    && (runtime.currentUltracode !== requestContext.ultracode || settingsUncertain);
  const nativeReconfigure = (effortChanged || modelChanged || settingsUncertain) && await canApplyNativeRuntimeSettings(runtime);

  if (ultracodeChanged || nativeReconfigure) {
    await waitForReaderQuiescent(runtime);
    const targetUltracode = requestContext.ultracode ?? runtime.currentUltracode;
    if (targetUltracode) {
      await assertUltracodeSupported(runtime.query, requestContext.options);
    }
    if (typeof runtime.query?.applyFlagSettings !== 'function') {
      // A runtime created without Ultracode on an older SDK already has it off.
      if (runtime.currentUltracode === true) throw new Error('The running Claude SDK cannot turn Ultracode off. Update Claude in Settings > Dependencies.');
    } else {
      try {
        await applyNativeFlagSettings(runtime.query, {
          ...(nativeReconfigure && (modelChanged || settingsUncertain) ? { model: targetResolvedModel || targetModel } : {}),
          ...(nativeReconfigure && (effortChanged || settingsUncertain) ? { effortLevel: targetEffort } : {}),
          // A native effort-only update turns Ultracode off. Carry its explicit
          // state in the same control request so the two UI controls stay independent.
          ...(typeof targetUltracode === 'boolean' ? { ultracode: targetUltracode } : {}),
        });
        runtime.nativeSettingsUncertain = false;
      } catch (error) {
        // Native settings may have been acknowledged before capability
        // verification failed. Resend the complete next-turn selection on the
        // next attempt, including an explicit off, without killing workers.
        runtime.nativeSettingsUncertain = true;
        throw error;
      }
    }
    runtime.currentUltracode = targetUltracode;
    if (nativeReconfigure) {
      runtime.currentEffort = targetEffort;
      runtime.currentModel = targetModel;
      runtime.currentResolvedModel = targetResolvedModel;
    }
  }

  const targetPermissionMode = normalizePermissionMode(requestContext.permissionMode);
  const applied = await applyPermissionModeToRuntime(runtime, targetPermissionMode);
  if (runtime.permissionModeUncertain) {
    throw new Error('Claude permission mode could not be restored. Retry with a fresh runtime.');
  }
  if (!applied) {
    console.error('[DAEMON] setPermissionMode failed; keeping local state unchanged:', targetPermissionMode);
  }

  // Compare both the SDK short name AND the resolved model ID: a settings-side
  // remap (e.g. sonnet -> "MiniMax-M2.5") changes only the resolved ID.
  // Pass the resolved ID to setModel, not the short name: the CLI subprocess
  // resolves short names against its OWN environment, which was frozen at spawn
  // time — the daemon-side env update in setModelEnvironmentVariables never
  // reaches a live subprocess. The resolved ID needs no env lookup. ([1m]
  // toggles never get here: they change the runtime signature, so acquireRuntime
  // rebuilds the runtime instead of reusing it.)
  if ((runtime.currentModel !== targetModel || runtime.currentResolvedModel !== targetResolvedModel)
      && typeof runtime.query?.setModel === 'function') {
    try {
      await runtime.query.setModel(targetResolvedModel || targetModel || undefined);
      runtime.currentModel = targetModel;
      runtime.currentResolvedModel = targetResolvedModel;
    } catch (error) {
      console.error('[DAEMON] setModel failed:', error.message);
    }
  }

  const targetThinking = requestContext.maxThinkingTokens ?? null;
  if (runtime.currentMaxThinkingTokens !== targetThinking && typeof runtime.query?.setMaxThinkingTokens === 'function') {
    try {
      await runtime.query.setMaxThinkingTokens(targetThinking);
      runtime.currentMaxThinkingTokens = targetThinking;
    } catch (error) {
      console.error('[DAEMON] setMaxThinkingTokens failed:', error.message);
    }
  }
}

function assertRuntimeOwnership(runtime, requestContext) {
  if (!runtime || runtime.closed) {
    const err = runtime?.terminalError || new Error('Runtime is closed');
    err.runtimeTerminated = true;
    throw err;
  }

  if (requestContext.runtimeSessionEpoch && runtime.runtimeSessionEpoch !== requestContext.runtimeSessionEpoch) {
    const err = new Error(
      `Runtime ownership mismatch: expected epoch ${requestContext.runtimeSessionEpoch}, got ${runtime.runtimeSessionEpoch || '(none)'}`
    );
    err.runtimeTerminated = true;
    throw err;
  }

  if (requestContext.requestedSessionId && runtime.sessionId && runtime.sessionId !== requestContext.requestedSessionId) {
    const err = new Error(
      `Runtime ownership mismatch: expected session ${requestContext.requestedSessionId}, got ${runtime.sessionId}`
    );
    err.runtimeTerminated = true;
    throw err;
  }
}

const acquireLocks = new Map();

export function sessionRuntimeLockKey(sessionId) {
  return `session:${sessionId}`;
}

function runtimeAcquireLockKey(requestContext) {
  return requestContext.requestedSessionId
    ? sessionRuntimeLockKey(requestContext.requestedSessionId)
    : `anonymous:${requestContext.runtimeSignature || '(none)'}`;
}

/**
 * Run an operation under the same per-runtime lock acquireRuntime uses, so a
 * side-question runtime check cannot race with a main send creating,
 * reconfiguring, or disposing that session's runtime.
 */
export async function withRuntimeAcquireLock(key, operation) {
  const previous = acquireLocks.get(key) || Promise.resolve();
  const operationPromise = previous.then(operation);
  const queued = operationPromise.catch(() => undefined);
  acquireLocks.set(key, queued);
  try {
    return await operationPromise;
  } finally {
    if (acquireLocks.get(key) === queued) {
      acquireLocks.delete(key);
    }
  }
}

export function isRuntimeActive(runtime) {
  return !!runtime && !runtime.closed && (
    (runtime.activeTurnCount || 0) > 0
    || !!runtime.cliTurnInFlight
    || (runtime.followUpSteers?.size || 0) > 0
    || (runtime.backgroundTaskIds?.size || 0) > 0
  );
}

function sameSettingSources(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  return a.length === b.length && a.every((source, index) => source === b[index]);
}

function runtimeSupplierRevision(runtime) {
  try {
    return JSON.parse(runtime.runtimeSignature).supplierRevision || null;
  } catch {
    return null;
  }
}

/**
 * A side question may reuse an active turn's runtime only when it selects the
 * same binding. Otherwise it must fail instead of reconfiguring or replacing
 * the runtime that owns the main turn.
 */
function assertSideQuestionRuntimeCompatible(runtime, requestContext) {
  const requestedModel = requestContext.resolvedModelId || requestContext.modelId || null;
  const runtimeModel = runtime.currentResolvedModel || runtime.currentModel || null;
  const modelCompatible = !requestContext.modelId || requestedModel === runtimeModel;
  const compatible = runtimeSupplierRevision(runtime) === (requestContext.supplier?.revision || null)
    && modelCompatible
    && runtime.currentEffort === (requestContext.options?.effort ?? null)
    && sameSettingSources(runtime.settingSources, requestContext.options?.settingSources);
  if (!compatible) {
    const error = new Error('The active Claude turn is using different settings. Wait for the turn to finish or stop it before asking a side question.');
    error.code = 'side_question_runtime_busy';
    throw error;
  }
}

async function canApplyNativeRuntimeSettings(runtime) {
  if (typeof runtime.query?.applyFlagSettings !== 'function' || typeof runtime.query?.initializationResult !== 'function') return false;
  const initialization = await runtime.query.initializationResult();
  return supportsIndependentUltracode(initialization?.claude_code_version);
}

async function canUpdateRuntimeSignature(runtime, signature) {
  try {
    const previous = JSON.parse(runtime.runtimeSignature);
    const next = JSON.parse(signature);
    delete previous.effort;
    delete next.effort;
    delete previous.model;
    delete next.model;
    return JSON.stringify(previous) === JSON.stringify(next) && await canApplyNativeRuntimeSettings(runtime);
  } catch {
    return false;
  }
}

async function acquireRuntimeUnlocked(requestContext, callbacks) {
  // Scheduling cleanup closes input synchronously and leaves the owner in the
  // registry until transport disposal settles. A hung unrelated cleanup must
  // not hold this request; its own retiring runtime is fenced below.
  await cleanupAnonymousFromRegistry((runtime) => disposeRuntime(runtime, callbacks), { waitForDisposal: false });
  await cleanupSessionsFromRegistry((runtime) => disposeRuntime(runtime, callbacks), { waitForDisposal: false });

  let runtime = findRuntimeForRequest(requestContext);

  // Stop releases the foreground send before its native interrupt handshake
  // finishes. A fast follow-up must wait for that retirement, never enqueue
  // into the query that the preceding Stop is about to close.
  if (runtime?.abortPromise) {
    // A previous turn's failed interrupt belongs to that Stop/send, not to
    // this new request. Retirement is the separate prerequisite for reuse.
    try { await runtime.abortPromise; } catch { /* checked independently below */ }
    if (!runtime.closed || getAllRuntimes().has(runtime)) {
      throw new Error('Claude is still closing the previous runtime. Retry after cleanup finishes.');
    }
    runtime = null;
  }

  // Input closure precedes asynchronous transport disposal. Never reuse that
  // runtime or erase its ownership fence while cleanup is still pending.
  // A stale closed entry with no pending cleanup is safe to evict.
  if (runtime && runtime.closed) {
    if (runtime.disposePromise && !runtime.disposeSettled) {
      throw new Error('Claude is still closing the previous runtime. Retry after cleanup finishes.');
    }
    console.log('[LIFECYCLE] discardClosedRuntime sessionId=' + (runtime.sessionId || '(new)')
      + ' epoch=' + (runtime.runtimeSessionEpoch || '(none)'));
    removeRuntime(runtime, callbacks?.removeSession);
    runtime = null;
  }

  if (runtime?.permissionModeUncertain) {
    await waitForReaderQuiescent(runtime);
    await disposeRuntime(runtime, callbacks);
    runtime = null;
  }

  if (runtime && requestContext.sideQuestion) {
    const inUse = isRuntimeActive(runtime) || runtime.pendingSideQuestions;
    if (runtime.runtimeSessionEpoch || inUse) assertRuntimeOwnership(runtime, requestContext);
    if (inUse) {
      assertSideQuestionRuntimeCompatible(runtime, requestContext);
      touchRuntime(runtime);
      return runtime;
    }
  }

  // Compatible main turns can stream alongside /btw. A change that would
  // reconfigure or dispose its query must wait for the bounded side requests.
  if (runtime?.sideQuestionsDrained && (runtime.runtimeSignature !== requestContext.runtimeSignature
      || runtime.currentResolvedModel !== (requestContext.resolvedModelId || null))) {
    await runtime.sideQuestionsDrained;
    assertRuntimeOwnership(runtime, { requestedSessionId: requestContext.requestedSessionId });
  }

  if (runtime && runtime.runtimeSignature !== requestContext.runtimeSignature
      && (requestContext.sideQuestion || !await canUpdateRuntimeSignature(runtime, requestContext.runtimeSignature))) {
    await waitForReaderQuiescent(runtime);
    if ((runtime.backgroundTaskIds?.size || 0) > 0) {
      throw new Error('Claude is still running background tasks. Wait for them to finish or stop them before changing settings that restart the session.');
    }
    await disposeRuntime(runtime, callbacks);
    runtime = null;
  }

  if (runtime && requestContext.runtimeSessionEpoch && runtime.runtimeSessionEpoch !== requestContext.runtimeSessionEpoch) {
    console.log('[LIFECYCLE] disposeRuntimeForEpochMismatch existing=' + (runtime.runtimeSessionEpoch || '(none)')
      + ' requested=' + requestContext.runtimeSessionEpoch);
    await disposeRuntime(runtime, callbacks);
    runtime = null;
  }

  if (!runtime) {
    runtime = await createRuntime(requestContext, callbacks);
  } else {
    console.log('[LIFECYCLE] reuseRuntime sessionId=' + (runtime.sessionId || '(new)')
      + ' epoch=' + (runtime.runtimeSessionEpoch || '(none)')
      + ' signature=' + runtime.runtimeSignature);
  }

  assertRuntimeOwnership(runtime, requestContext);
  if (requestContext.sideQuestion) {
    // Another acquisition may have changed the model under an unchanged
    // signature. Never let a best-effort control failure pick the old model.
    assertSideQuestionRuntimeCompatible(runtime, requestContext);
  } else {
    await applyDynamicControls(runtime, requestContext);
  }
  runtime.runtimeSignature = requestContext.runtimeSignature;
  touchRuntime(runtime);
  return runtime;
}

export async function acquireRuntime(requestContext, callbacks) {
  return withRuntimeAcquireLock(
    runtimeAcquireLockKey(requestContext),
    async () => {
      const runtime = await acquireRuntimeUnlocked(requestContext, callbacks);
      callbacks?.onAcquired?.(runtime);
      return runtime;
    }
  );
}

export async function cleanupStaleAnonymousRuntimes(callbacks) {
  return cleanupAnonymousFromRegistry((runtime) => disposeRuntime(runtime, callbacks), { waitForDisposal: false });
}

export async function cleanupStaleSessionRuntimes(callbacks) {
  return cleanupSessionsFromRegistry((runtime) => disposeRuntime(runtime, callbacks), { waitForDisposal: false });
}

export { beginRuntimeTurn, endRuntimeTurn, touchRuntime, applyDynamicControls, emitDaemonEvent };
