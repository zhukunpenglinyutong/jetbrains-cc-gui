/**
 * Persistent PI RPC runtime service (daemon mode).
 *
 * Owns one long-lived `pi --mode rpc` process per channel/session epoch and
 * adapts its JSONL protocol to the shared marker protocol. PI exposes native
 * steering only in RPC mode; `--print` exits with the turn and cannot steer.
 *
 */

import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { supportsPiRpc } from './rpc-compatibility.js';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { homedir } from 'node:os';
import {
  buildCliSpawnEnv,
  resolvePiCliPath,
  resolveCliSpawn,
} from '../../utils/cli-path.js';
import { killChildTree } from '../../utils/cli-spawn.js';
import {
  beginStream,
  createToolIds,
  emitSendError,
  emitSessionId,
  endStream,
  isNonEmptySessionId,
  rejectInvalidResume,
} from '../../utils/marker-protocol.js';
import {
  cleanupMaterializedImagePaths,
} from '../../utils/cli-image-input.js';
import {
  buildPiRpcArgs,
  emitPiEventMarkers,
  preparePiPrompt,
  sendPreparedPiPrint,
} from './message-service.js';

const RUNTIMES = new Map();
const SENDS = new Map();
const IDLE_TIMEOUT_MS = 5 * 60_000;
let idleTimeoutMs = IDLE_TIMEOUT_MS;
const REQUEST_TIMEOUT_MS = 15_000;
const STARTUP_TIMEOUT_MS = 15_000;
const ABORT_TIMEOUT_MS = 3_000;
const HANDLED_IDLE_CHECK_MS = 500;
const STOP_GRACE_MS = 5_500;
const MAX_RECENT_STEER_IDS = 256;

let promptTimeoutMs = REQUEST_TIMEOUT_MS;
let nextRequestId = 0;
let steerEventSink = null;
let steerRequestTimeoutMs = REQUEST_TIMEOUT_MS;

function runtimeKey(params = {}) {
  const channelId = String(params.channelId || params.sessionId || 'default').trim() || 'default';
  const epoch = String(
    params.runtimeSessionEpoch || params.sessionEpoch || params.epoch || 'default'
  ).trim() || 'default';
  return `${channelId}::${epoch}`;
}

function runtimeConfig(params = {}) {
  return {
    channelId: String(params.channelId || params.sessionId || 'default').trim() || 'default',
    epoch: String(
      params.runtimeSessionEpoch || params.sessionEpoch || params.epoch || 'default'
    ).trim() || 'default',
    requestedSessionId: typeof params.sessionId === 'string' ? params.sessionId.trim() : '',
    cwd: params.cwd && params.cwd !== 'undefined' && params.cwd !== 'null'
      ? String(params.cwd) : process.cwd(),
    model: params.model != null ? String(params.model) : '',
    reasoningEffort: params.reasoningEffort != null ? String(params.reasoningEffort) : '',
  };
}

export function matchesPiTarget(send, target) {
  return Boolean(send && target.channelId && send.channelId === target.channelId
    && target.runtimeSessionEpoch && send.runtimeSessionEpoch === target.runtimeSessionEpoch
    && (!target.sessionId || send.sessionId === target.sessionId)
    && (!target.turnId || send.turnId === target.turnId));
}

function startupError(text) {
  if (/session.{0,60}(not found|does not exist)|no (matching )?session|could not find session/i.test(text)) {
    return 'PI session not found. Check the session and working directory.';
  }
  if (/permission denied|EACCES/i.test(text)) return 'PI startup failed: permission denied';
  if (/ENOENT|not recognized|command not found/i.test(text)) return 'PI executable not found';
  return 'PI runtime closed during startup';
}

function emitProcessLevel(obj) {
  if (steerEventSink) {
    try {
      steerEventSink(obj);
    } catch (error) {
      console.error('[PI] steer event sink failed:', error?.message || error);
    }
    return;
  }
  const write = process.stdout._originalStdoutWrite;
  if (write) {
    write.call(process.stdout, JSON.stringify(obj) + '\n', 'utf8');
  } else {
    process.stdout.write(JSON.stringify(obj) + '\n', 'utf8');
  }
}

function emitSteerResult(runtime, record, status, extra = {}) {
  const payload = {
    type: 'daemon',
    event: 'steer_result',
    provider: 'pi',
    steerId: record.steerId,
    turnId: record.turnId,
    sessionId: runtime.sessionId || runtime.requestedSessionId || '',
    channelId: runtime.channelId,
    runtimeSessionEpoch: runtime.epoch,
    status,
    ...extra,
  };
  emitProcessLevel(payload);
}

function cleanupImages(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return;
  cleanupMaterializedImagePaths(paths).catch((error) => {
    console.error('[PI] failed to clean materialized images:', error?.message || error);
  });
}

function rememberSteerId(runtime, steerId) {
  if (!steerId || runtime.seenSteerIds.has(steerId)) return;
  runtime.seenSteerIds.add(steerId);
  runtime.recentSteerIds.push(steerId);
  while (runtime.recentSteerIds.length > MAX_RECENT_STEER_IDS) {
    const oldest = runtime.recentSteerIds.shift();
    runtime.seenSteerIds.delete(oldest);
  }
}

function sessionFingerprint(file) {
  if (!file) return null;
  try {
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.size}:${stat.mtimeNs}` : null;
  } catch {
    return null;
  }
}

function updateRuntimeSessionState(runtime, state) {
  const file = typeof state?.sessionFile === 'string' ? state.sessionFile : '';
  runtime.sessionFile = file;
  runtime.sessionFingerprint = sessionFingerprint(file);
  runtime.lastMessageCount = Number.isFinite(state?.messageCount) ? state.messageCount : null;
}

function isRuntimeUsable(runtime) {
  return Boolean(runtime && runtime.alive && runtime.child && runtime.child.exitCode === null);
}

function isSameActiveTurn(runtime, turn) {
  return Boolean(runtime && turn && runtime.activeTurn === turn && !turn.settled && !turn.cancelled);
}

function createSpawnInvocation(bin, args, cwd, env) {
  return resolveCliSpawn(bin, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    preferDirectShim: true,
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
}

function rejectPendingRequests(runtime, error) {
  if (error && !error.code) error.code = 'PI_RUNTIME_CLOSED';
  for (const pending of runtime.pendingRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  runtime.pendingRequests.clear();
}

function cleanupSteerRecord(record) {
  cleanupImages(record.imagePaths);
  record.imagePaths = [];
}

function clearPendingSteers(runtime, { undeliveredReason = null } = {}) {
  const records = runtime.pendingSteers;
  runtime.pendingSteers = [];
  for (const record of records) {
    rememberSteerId(runtime, record.steerId);
    if (record.state !== 'folded') {
      record.state = 'undelivered';
      const reason = undeliveredReason === 'cancelled'
        ? (record.authoritativeUndelivered ? 'cancelled' : 'delivery_unknown')
        : undeliveredReason || 'delivery_unknown';
      emitSteerResult(runtime, record, 'undelivered', { reason });
    }
    cleanupSteerRecord(record);
  }
}

function settleActiveTurn(
  runtime,
  { aborted = false, error = null, undeliveredReason = null } = {}
) {
  const turn = runtime.activeTurn;
  if (!turn || turn.settled) return;
  turn.settled = true;
  clearTimeout(turn.idleCheck);
  turn.aborted = turn.aborted || Boolean(aborted);
  if (error) turn.error = error;
  turn.uncertain ||= runtime.pendingSteers.some(record => record.state === 'sending')
    || runtime.queue.steering.length > 0 || runtime.queue.followUp.length > 0;
  clearPendingSteers(runtime, { undeliveredReason });
  turn.resolve();
}

function closeRuntime(runtime, error) {
  if (!runtime.alive) return;
  runtime.alive = false;
  clearTimeout(runtime.idleTimer);
  if (RUNTIMES.get(runtime.key) === runtime) RUNTIMES.delete(runtime.key);
  rejectPendingRequests(runtime, error);
  settleActiveTurn(runtime, {
    aborted: runtime.stopped,
    error: error.message,
    undeliveredReason: runtime.activeTurn?.cancelled ? 'cancelled' : 'runtime_closed',
  });
}

function terminatePiChild(child, force) {
  return new Promise(resolve => {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let forceTimer;
    const finish = exited => {
      child.off('exit', onExit);
      clearTimeout(timer);
      clearTimeout(forceTimer);
      resolve(exited);
    };
    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        finish(true);
        return;
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // The exit check below determines whether termination was confirmed.
      }
      forceTimer = setTimeout(() => {
        finish(child.exitCode !== null || child.signalCode !== null);
      }, 1_000);
    }, STOP_GRACE_MS);
    const onExit = () => finish(true);
    child.once('exit', onExit);
    // SIGTERM lets Pi execute input hooks concurrently with session_shutdown.
    // RPC and print children run in their own process groups on POSIX.
    if (!force || (process.platform === 'win32' && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(child.spawnfile))) {
      killChildTree(child, 'PI');
      return;
    }
    try {
      if (process.platform === 'win32') child.kill('SIGKILL');
      else process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        finish(false);
      }
    }
  });
}

function stopRuntime(runtime) {
  if (runtime.closing) return runtime.closing;
  const turn = runtime.activeTurn;
  const force = turn && (!turn.settled || turn.uncertain || turn.cancelled);
  runtime.stopped = true;
  closeRuntime(runtime, new Error('PI runtime closed'));
  runtime.closing = terminatePiChild(runtime.child, force);
  return runtime.closing;
}

function armIdleReaper(runtime) {
  clearTimeout(runtime.idleTimer);
  runtime.idleTimer = setTimeout(() => {
    if (!runtime.activeTurn && !SENDS.has(runtime.key)) void stopRuntime(runtime);
  }, idleTimeoutMs);
  runtime.idleTimer.unref?.();
}

function writeFireAndForget(runtime, payload) {
  if (!isRuntimeUsable(runtime) || !runtime.child.stdin || runtime.child.stdin.destroyed) return;
  try {
    runtime.child.stdin.write(JSON.stringify(payload) + '\n');
  } catch {
    // The runtime exit path will surface the failure.
  }
}

function request(runtime, type, payload = {}, timeoutMs = REQUEST_TIMEOUT_MS, steerRecord) {
  const id = `pi-${++nextRequestId}`;
  return new Promise((resolve, reject) => {
    const input = runtime.child?.stdin;
    if (!isRuntimeUsable(runtime) || !input?.writable) {
      reject(Object.assign(new Error('PI runtime is closed'), { code: 'PI_NOT_WRITTEN' }));
      return;
    }
    const fail = error => {
      if (!error || !runtime.pendingRequests.delete(id)) return;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`PI ${type} timed out after ${timeoutMs}ms`), { code: 'PI_REQUEST_TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();
    runtime.pendingRequests.set(id, { type, resolve, reject, timer, steerRecord });
    try {
      input.write(JSON.stringify({ id, type, ...payload }) + '\n', 'utf8', fail);
    } catch (error) {
      fail(error);
    }
  });
}

async function requestOk(runtime, type, payload = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const response = await request(runtime, type, payload, timeoutMs);
  if (!response || response.success !== true) {
    throw new Error(response?.error || `PI ${type} failed`);
  }
  return response;
}

async function queryState(runtime) {
  const response = await requestOk(runtime, 'get_state', {}, STARTUP_TIMEOUT_MS);
  return response.data && typeof response.data === 'object' ? response.data : {};
}

function extractUserMessageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && part.type === 'text' && typeof part.text === 'string') return part.text;
      return '';
    })
    .join('');
}

function foldSteerRecord(runtime, record) {
  if (!record || record.ambiguous || record.state === 'folded' || record.state === 'undelivered') return;
  record.state = 'folded';
  emitSteerResult(runtime, record, 'folded', { atResult: false });
}

// Pi appends a queue slot before acknowledging each serialized steer. It
// removes that slot just before emitting the corresponding user message.
function updateQueueSlots(runtime, texts) {
  const slots = runtime.queueSlots;
  if (texts.length === slots.length && slots.every((slot, i) => slot.text === texts[i])) return;
  if (texts.length === slots.length + 1 && slots.every((slot, i) => slot.text === texts[i])) {
    const text = texts.at(-1);
    const record = runtime.pendingSteers.find(item => item.state === 'sending' && !item.slotAssigned);
    if (record) record.slotAssigned = true;
    for (const slot of slots) {
      if (slot.text !== text) continue;
      if (slot.record) slot.record.ambiguous = true;
      if (record) record.ambiguous = true;
    }
    slots.push({ text, record });
    return;
  }
  if (texts.length === slots.length - 1) {
    const firstDifference = slots.findIndex((slot, i) => slot.text !== texts[i]);
    if (firstDifference >= 0 && texts.slice(firstDifference).every((text, i) =>
      text === slots[firstDifference + i + 1].text)) {
      const [removed] = slots.splice(firstDifference, 1);
      if (removed.record && !removed.record.ambiguous) {
        removed.record.state = 'dequeued';
        removed.record.nativeText = removed.text;
      }
      return;
    }
  }
  // A bulk removal, reorder or rewrite cannot identify a unique delivery.
  runtime.queueSlots = texts.map(text => ({ text }));
}

function handleUserMessage(runtime, text) {
  const turn = runtime.activeTurn;
  // The initial prompt may have been expanded by a template or an extension.
  if (!turn.initialUserSeen) {
    turn.initialUserSeen = true;
    return;
  }
  if (turn.cancelled) return;
  const matches = runtime.pendingSteers.filter(record =>
    record.state === 'dequeued' && record.nativeText === text && !record.ambiguous);
  if (matches.length === 1) {
    foldSteerRecord(runtime, matches[0]);
  } else {
    for (const record of matches) record.ambiguous = true;
  }
}

function correlateClearedSteers(slots, cleared) {
  // Pi can publish an empty queue before answering clear_queue. Match the
  // actual response against the snapshot taken immediately before the request.
  if (!Array.isArray(cleared) || cleared.length !== slots.length
      || !slots.every((slot, index) => slot.text === cleared[index])) return;
  for (const { record } of slots) {
    if (record && !record.ambiguous) record.authoritativeUndelivered = true;
  }
}

function publishSessionIfSaved(runtime, turn) {
  if (turn.sessionIdPublished || turn.cancelled || !turn.initialUserSeen) return;
  if (runtime.sessionFile && !sessionFingerprint(runtime.sessionFile)) return;
  turn.sessionIdPublished = true;
  runtime.sessionIdPublished = true;
  emitSessionId(turn.sessionId);
}

function startTurnStream(turn) {
  if (turn.streamStarted) return;
  turn.streamStarted = true;
  beginStream();
}

function handleEvent(runtime, event) {
  if (!runtime.alive || !event || typeof event !== 'object') return;

  if (event.type === 'extension_ui_request') {
    if (
      typeof event.id === 'string'
      && ['select', 'confirm', 'input', 'editor'].includes(event.method)
    ) {
      writeFireAndForget(runtime, {
        type: 'extension_ui_response',
        id: event.id,
        cancelled: true,
      });
    }
    return;
  }

  if (event.type === 'response') {
    const pending = typeof event.id === 'string' ? runtime.pendingRequests.get(event.id) : null;
    if (pending) {
      clearTimeout(pending.timer);
      runtime.pendingRequests.delete(event.id);
      if (pending.type === 'prompt' && event.success === true) {
        const turn = runtime.activeTurn;
        if (isSameActiveTurn(runtime, turn)) turn.promptAcknowledged = true;
      }
      const record = pending.steerRecord;
      if (record?.state === 'sending' && event.success === true) {
        record.state = event.data?.disposition === 'queued' ? 'queued' : 'handled';
      }
      pending.resolve(event);
    }
    return;
  }

  if (event.type === 'queue_update') {
    const steering = Array.isArray(event.steering) ? event.steering.slice() : [];
    updateQueueSlots(runtime, steering);
    runtime.queue = {
      steering,
      followUp: Array.isArray(event.followUp) ? event.followUp.slice() : [],
    };
    return;
  }

  const turn = runtime.activeTurn;
  if (!turn || turn.settled) return;

  if (event.type === 'agent_start' || event.type === 'message_start') turn.agentStarted = true;
  if (turn.initialUserSeen && event.type !== 'message_start') publishSessionIfSaved(runtime, turn);

  if (event.type === 'message_start') {
    const message = event.message;
    if (message?.role === 'user') {
      handleUserMessage(runtime, extractUserMessageText(message));
    }
    return;
  }

  if (event.type === 'message_end') {
    const message = event.message;
    if (message?.role === 'user') startTurnStream(turn);
    if (message?.role === 'assistant') {
      startTurnStream(turn);
      if (message.stopReason === 'error') {
        turn.error = typeof message.errorMessage === 'string' && message.errorMessage
          ? message.errorMessage : 'PI model error';
      } else {
        // A successful continuation (for example after context compaction)
        // supersedes an earlier model error in the same turn.
        turn.error = null;
        if (message.stopReason === 'aborted') turn.aborted = true;
      }
    }
    emitPiEventMarkers(event, turn.ids);
    return;
  }

  if (event.type === 'message_update'
      || event.type === 'tool_execution_start'
      || event.type === 'tool_execution_end') {
    startTurnStream(turn);
    emitPiEventMarkers(event, turn.ids);
    return;
  }

  if (event.type === 'auto_retry_end') {
    if (event.success === false && typeof event.finalError === 'string' && event.finalError) {
      turn.error = event.finalError;
    } else if (event.success === true) {
      turn.error = null;
    }
    return;
  }

  if (event.type === 'agent_settled') {
    if (turn.promptAcknowledged) startTurnStream(turn);
    settleActiveTurn(runtime, {
      aborted: turn.cancelled || Boolean(event.aborted),
      error: turn.error,
      undeliveredReason: turn.cancelled || event.aborted ? 'cancelled' : null,
    });
  }
}

function consumeBufferedLines(runtime) {
  let newline;
  while ((newline = runtime.stdoutBuffer.indexOf('\n')) >= 0) {
    let line = runtime.stdoutBuffer.slice(0, newline);
    runtime.stdoutBuffer = runtime.stdoutBuffer.slice(newline + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (runtime.activeTurn) runtime.activeTurn.handleEvent(event);
    else handleEvent(runtime, event);
  }
}

function consumeStdout(runtime, chunk) {
  runtime.stdoutBuffer += runtime.stdoutDecoder.write(chunk);
  consumeBufferedLines(runtime);
}

function attachProcess(runtime, child) {
  runtime.child = child;
  runtime.alive = true;
  runtime.stdoutBuffer = '';
  runtime.stdoutDecoder = new StringDecoder('utf8');

  child.stdout.on('data', (chunk) => consumeStdout(runtime, chunk));
  child.stdout.on('end', () => {
    const tail = runtime.stdoutDecoder.end();
    if (tail) runtime.stdoutBuffer += tail;
    consumeBufferedLines(runtime);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    if (!runtime.sessionId) runtime.stderrTail = (runtime.stderrTail + chunk).slice(-2048);
  });
  child.stdin.on('error', error => {
    rejectPendingRequests(runtime, error);
    void stopRuntime(runtime);
  });
  child.on('error', error => closeRuntime(runtime, new Error(startupError(error.message))));
  child.on('exit', (code, signal) => {
    const message = runtime.sessionId ? `PI runtime exited (code=${code}, signal=${signal})`
      : startupError(runtime.stderrTail);
    closeRuntime(runtime, new Error(message));
  });
}

async function createRuntime(config) {
  const bin = resolvePiCliPath();
  const args = buildPiRpcArgs({
    sessionId: config.requestedSessionId,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
  });
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const env = buildCliSpawnEnv(bin, home);
  const invocation = createSpawnInvocation(bin, args, config.cwd, env);
  const child = spawn(invocation.file, invocation.args, invocation.options);

  const runtime = {
    key: runtimeKey(config),
    channelId: config.channelId,
    epoch: config.epoch,
    requestedSessionId: config.requestedSessionId,
    cwd: config.cwd,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    child: null,
    alive: false,
    stopped: false,
    sessionId: '',
    sessionIdPublished: false,
    stdoutBuffer: '',
    stdoutDecoder: null,
    stderrTail: '',
    pendingRequests: new Map(),
    activeTurn: null,
    pendingSteers: [],
    inflightSteerIds: new Set(),
    seenSteerIds: new Set(),
    recentSteerIds: [],
    queue: { steering: [], followUp: [] },
    queueSlots: [],
  };
  attachProcess(runtime, child);
  RUNTIMES.set(runtime.key, runtime);

  try {
    const state = await queryState(runtime);
    runtime.sessionId = typeof state.sessionId === 'string' ? state.sessionId : '';
    updateRuntimeSessionState(runtime, state);
    if (config.requestedSessionId && config.requestedSessionId !== runtime.sessionId) {
      throw new Error('PI did not resume the requested session');
    }
    if (config.requestedSessionId && runtime.sessionFile && !runtime.sessionFingerprint) {
      throw new Error('PI session history file is missing; refusing to create a replacement history');
    }
    if (!isNonEmptySessionId(runtime.sessionId)) {
      throw new Error('PI returned an invalid session id');
    }
    runtime.sessionIdPublished = Boolean(config.requestedSessionId);
    runtime.stderrTail = '';
    return runtime;
  } catch (error) {
    await stopRuntime(runtime);
    if (runtime.stderrTail) throw new Error(startupError(runtime.stderrTail));
    throw error;
  }
}

function needsRespawn(runtime, config) {
  if (runtime.cwd !== config.cwd
      || runtime.model !== config.model
      || runtime.reasoningEffort !== config.reasoningEffort) {
    return true;
  }
  if (config.requestedSessionId && runtime.sessionId
      && config.requestedSessionId !== runtime.sessionId) {
    return true;
  }
  return false;
}

async function ensureRuntime(config, turn) {
  const key = runtimeKey(config);
  const current = RUNTIMES.get(key);
  const resumeSessionId = config.requestedSessionId
    || (current?.sessionIdPublished ? current.sessionId : '');
  if (isRuntimeUsable(current) && !needsRespawn(current, config)) {
    clearTimeout(current.idleTimer);
    const state = await queryState(current).catch(() => null);
    const fingerprint = sessionFingerprint(current.sessionFile);
    if (current.sessionFile && !fingerprint && resumeSessionId) {
      armIdleReaper(current);
      throw new Error('PI session history file is missing; refusing to create a replacement history');
    }
    if (!turn.cancelled && state?.isStreaming === false && !state.isCompacting
        && (state.queuedMessageCount ?? state.pendingMessageCount) === 0
        && state.sessionId === current.sessionId
        && (current.lastMessageCount == null || state.messageCount === current.lastMessageCount)
        && (state.sessionFile || '') === current.sessionFile
        && fingerprint === current.sessionFingerprint) {
      return current;
    }
    await stopRuntime(current);
  }
  for (const other of RUNTIMES.values()) {
    if (other.channelId === config.channelId) await stopRuntime(other);
  }
  if (turn.cancelled) return null;
  const supported = await supportsPiRpc(config.cwd);
  if (!supported || turn.cancelled) return null;
  return createRuntime({ ...config, requestedSessionId: resumeSessionId });
}

function createTurn(params) {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {
    channelId: params.channelId,
    runtimeSessionEpoch: params.runtimeSessionEpoch,
    sessionId: params.sessionId || '',
    turnId: params.turnId || randomUUID(),
    ids: createToolIds(),
    streamStarted: false,
    promptAcknowledged: false,
    initialUserSeen: false,
    agentStarted: false,
    sessionIdPublished: false,
    settled: false,
    cancelled: false,
    aborted: false,
    uncertain: false,
    error: null,
    writes: Promise.resolve(),
    promise,
    resolve,
  };
}

const cancelled = () => ({ outcome: 'cancelled', error: 'User interrupted' });

// A local extension command need not emit agent_settled. Allow its deferred
// sendUserMessage to start, then retire an idle peer before releasing the turn.
async function checkHandledCommand(runtime, turn) {
  if (!isSameActiveTurn(runtime, turn) || turn.agentStarted) return;
  try {
    const state = await queryState(runtime);
    if (!isSameActiveTurn(runtime, turn) || turn.agentStarted || state.isStreaming) return;
    if (state.isCompacting || (state.queuedMessageCount ?? state.pendingMessageCount) > 0) {
      turn.idleCheck = setTimeout(checkHandledCommand, HANDLED_IDLE_CHECK_MS, runtime, turn);
      return;
    }
    turn.uncertain = true;
    startTurnStream(turn);
    settleActiveTurn(runtime);
  } catch (error) {
    if (!isSameActiveTurn(runtime, turn)) return;
    turn.uncertain = true;
    settleActiveTurn(runtime, { error: error.message });
  }
}

export async function sendMessagePersistent(params = {}) {
  const rejection = rejectInvalidResume(params.sessionId);
  if (rejection) return rejection;
  const config = runtimeConfig(params);
  const key = runtimeKey(config);
  if (SENDS.has(key)) return { outcome: 'error', error: 'PI runtime is already processing a turn' };
  const turn = createTurn(params);
  SENDS.set(key, turn);
  let runtime;
  let prepared;
  try {
    prepared = await preparePiPrompt(params.message, params.attachments);
    if (turn.cancelled) return cancelled();
    runtime = await ensureRuntime(config, turn);
    if (turn.cancelled) return cancelled();
    if (runtime === null) {
      beginStream();
      const result = await sendPreparedPiPrint(prepared.promptText, params, child => {
        turn.printChild = child;
      });
      return turn.cancelled ? cancelled() : result;
    }
    turn.sessionId = runtime.sessionId;
    turn.handleEvent = AsyncResource.bind(event => handleEvent(runtime, event));
    runtime.activeTurn = turn;
    if (turn.cancelled) return cancelled();
    const response = await requestOk(runtime, 'prompt', { message: prepared.promptText }, promptTimeoutMs);
    turn.promptDisposition = response.data?.disposition || 'started';
    if (turn.promptDisposition === 'handled' && !turn.settled && !turn.agentStarted) {
      turn.idleCheck = setTimeout(checkHandledCommand, HANDLED_IDLE_CHECK_MS, runtime, turn);
    }
    await turn.promise;
    if (turn.cancelled || turn.aborted) return cancelled();
    if (turn.error) {
      emitSendError(turn.error, 'PI');
      return { outcome: 'error', error: turn.error };
    }
    return { outcome: 'completed' };
  } catch (error) {
    const terminated = !runtime || await stopRuntime(runtime);
    if (!terminated) {
      const message = 'PI termination could not be confirmed. Prompt delivery is unknown.';
      emitSendError(message, 'PI');
      return { outcome: 'error', error: message, deliveryUnconfirmed: true };
    }
    if (turn.cancelled) return cancelled();
    const message = error?.message || String(error);
    if (!turn.streamStarted) {
      turn.streamStarted = true;
      beginStream();
    }
    emitSendError(message, 'PI');
    return { outcome: 'error', error: message };
  } finally {
    if (turn.stopping) await turn.stopping;
    if (!turn.cancelled && !turn.aborted && !turn.uncertain && isRuntimeUsable(runtime)) {
      try {
        const state = await queryState(runtime);
        const queued = state.queuedMessageCount ?? state.pendingMessageCount;
        const reportedFile = typeof state.sessionFile === 'string' ? state.sessionFile : '';
        turn.uncertain = state.sessionId !== runtime.sessionId || state.isStreaming !== false || queued !== 0
          || Boolean(runtime.sessionFile && reportedFile !== runtime.sessionFile);
        updateRuntimeSessionState(runtime, state);
        turn.uncertain ||= Boolean(reportedFile && !runtime.sessionFingerprint);
      } catch {
        turn.uncertain = true;
      }
    }
    if (runtime) {
      if (turn.cancelled || turn.uncertain || turn.aborted) await stopRuntime(runtime);
      if (runtime.activeTurn === turn) runtime.activeTurn = null;
      if (isRuntimeUsable(runtime)) armIdleReaper(runtime);
    }
    await cleanupMaterializedImagePaths(prepared?.imagePaths || []).catch(() => {});
    SENDS.delete(key);
    if (turn.streamStarted) endStream();
  }
}

export async function steerPersistent(params = {}) {
  const steerId = typeof params.steerId === 'string' ? params.steerId.trim() : '';
  const fail = reason => ({ accepted: false, steerId, reason });
  if (!steerId) return fail('invalid_steer_id');
  const runtime = RUNTIMES.get(runtimeKey(params));
  if (!isRuntimeUsable(runtime)) return fail('runtime_closed');
  if (params.sessionId !== runtime.sessionId) return fail('session_mismatch');
  if (runtime.seenSteerIds.has(steerId) || runtime.inflightSteerIds.has(steerId)
      || runtime.pendingSteers.some(record => record.steerId === steerId)) return fail('duplicate_steer_id');
  const turn = runtime.activeTurn;
  if (!isSameActiveTurn(runtime, turn) || params.turnId !== turn.turnId) return fail('no_active_turn');
  runtime.inflightSteerIds.add(steerId);
  const write = turn.writes.then(async () => {
    if (!isSameActiveTurn(runtime, turn) || turn.uncertain) return fail('no_active_turn');
    let state;
    try {
      state = await queryState(runtime);
    } catch {
      return fail('runtime_closed');
    }
    if (!isSameActiveTurn(runtime, turn) || state.isStreaming !== true) return fail('no_active_turn');
    if (state.sessionId !== params.sessionId) return fail('session_mismatch');
    let prepared;
    try {
      prepared = await preparePiPrompt(params.message, params.attachments);
    } catch {
      return fail('attachment_failed');
    }
    if (!isSameActiveTurn(runtime, turn)) {
      cleanupImages(prepared.imagePaths);
      return fail('no_active_turn');
    }
    const record = {
      steerId, turnId: turn.turnId, state: 'sending',
      imagePaths: prepared.imagePaths,
    };
    runtime.inflightSteerIds.delete(steerId);
    runtime.pendingSteers.push(record);
    let response;
    try {
      response = await request(runtime, 'steer', { message: prepared.promptText }, steerRequestTimeoutMs, record);
    } catch (error) {
      if (record.state === 'undelivered') return fail('no_active_turn');
      if (error.code !== 'PI_NOT_WRITTEN') {
        turn.uncertain = true;
        return { accepted: true, steerId, disposition: 'queued', deliveryUnconfirmed: true };
      }
    }
    if (record.state === 'undelivered' || turn.cancelled) return fail('no_active_turn');
    if (!response?.success) {
      runtime.pendingSteers = runtime.pendingSteers.filter(candidate => candidate !== record);
      cleanupSteerRecord(record);
      return fail(/not.*(stream|running)|idle/i.test(response?.error) ? 'no_active_turn' : 'runtime_closed');
    }
    const disposition = response.data?.disposition;
    rememberSteerId(runtime, steerId);
    return { accepted: true, steerId, disposition };
  });
  turn.writes = write.catch(() => {});
  try {
    return await write;
  } finally {
    runtime.inflightSteerIds.delete(steerId);
  }
}

export async function getCapabilities(params = {}) {
  const runtime = RUNTIMES.get(runtimeKey(params));
  const turn = runtime?.activeTurn;
  const disabled = { steer: false, runtimeSessionEpoch: runtime?.epoch || params.runtimeSessionEpoch || '' };
  if (!isSameActiveTurn(runtime, turn) || turn.uncertain) return disabled;
  if (params.sessionId !== runtime.sessionId) return { ...disabled, reason: 'session_mismatch' };
  try {
    const state = await queryState(runtime);
    if (state.isStreaming !== true || state.sessionId !== runtime.sessionId
        || !isSameActiveTurn(runtime, turn)) return disabled;
    return { steer: true, runtimeSessionEpoch: runtime.epoch, sessionId: runtime.sessionId, turnId: turn.turnId };
  } catch {
    return disabled;
  }
}

async function stopTurn(runtime, turn) {
  if (turn.printChild) {
    return terminatePiChild(turn.printChild, true);
  }
  if (!runtime) return;
  // Clicks waiting on a previous write or image preparation have not reached Pi.
  for (const steerId of runtime.inflightSteerIds) {
    emitSteerResult(runtime, { steerId, turnId: turn.turnId }, 'undelivered', { reason: 'cancelled' });
  }
  let terminated = false;
  try {
    const hasUnmappedWrite = runtime.pendingSteers.some(record =>
      record.state === 'sending'
      && !runtime.queueSlots.some(slot => slot.record === record));
    if (turn.promptDisposition === 'started' && !hasUnmappedWrite) {
      const slots = runtime.queueSlots.slice();
      const cleared = await requestOk(runtime, 'clear_queue', {}, ABORT_TIMEOUT_MS);
      correlateClearedSteers(slots, cleared.data?.steering);
      if (!turn.settled) await requestOk(runtime, 'abort', {}, ABORT_TIMEOUT_MS);
    }
  } catch {
    turn.uncertain = true;
  } finally {
    terminated = await stopRuntime(runtime);
    if (!terminated) turn.uncertain = true;
  }
  return terminated;
}

export async function abortTurnPersistent(params = {}) {
  const key = runtimeKey(params);
  const turn = SENDS.get(key);
  if (!params.turnId || !matchesPiTarget(turn, params) || turn.settled) return { stopped: false };
  turn.cancelled = true;
  turn.stopping ??= stopTurn(RUNTIMES.get(key), turn);
  const stopped = await turn.stopping;
  return stopped === false ? { stopped: false, deliveryUnconfirmed: true } : { stopped: true };
}

export async function resetRuntimePersistent(params = {}) {
  if (!params.channelId || !params.runtimeSessionEpoch) return { reset: 0 };
  const key = runtimeKey(params);
  const turn = SENDS.get(key);
  const runtime = RUNTIMES.get(key);
  if (turn) {
    turn.cancelled = true;
    if (turn.printChild) killChildTree(turn.printChild, 'PI');
  }
  if (runtime) {
    if (turn) settleActiveTurn(runtime, { aborted: true, undeliveredReason: 'runtime_closed' });
    await stopRuntime(runtime);
  }
  return { reset: runtime || turn ? 1 : 0 };
}

export async function shutdownPersistentRuntimes() {
  for (const turn of SENDS.values()) {
    turn.cancelled = true;
    if (turn.printChild) killChildTree(turn.printChild, 'PI');
  }
  await Promise.allSettled([...RUNTIMES.values()].map(runtime => stopRuntime(runtime)));
}

export function getRuntimeSnapshot() {
  const runtimes = [...RUNTIMES.values()];
  return {
    runtimeCount: runtimes.length,
    activeTurnCount: runtimes.filter((runtime) => Boolean(runtime.activeTurn)).length,
    streamingCount: runtimes.filter(runtime => runtime.activeTurn?.streamStarted && !runtime.activeTurn.settled).length,
    pendingSteerCount: runtimes.reduce((total, runtime) => total + runtime.pendingSteers.length, 0),
  };
}

export const __testing = {
  runtimeKey,
  runtimeConfig,
  extractUserMessageText,
  getRuntimeCount: () => RUNTIMES.size,
  getRuntime: (params) => RUNTIMES.get(runtimeKey(params)),
  setSteerEventSink: (sink) => {
    steerEventSink = typeof sink === 'function' ? sink : null;
  },
  setSteerRequestTimeoutMs: (ms) => {
    steerRequestTimeoutMs = Number.isFinite(ms) && ms > 0 ? ms : REQUEST_TIMEOUT_MS;
  },
  setIdleTimeoutMs: ms => { idleTimeoutMs = ms; },
  setPromptTimeoutMs: ms => { promptTimeoutMs = ms; },
  async resetAll() {
    promptTimeoutMs = REQUEST_TIMEOUT_MS;
    idleTimeoutMs = IDLE_TIMEOUT_MS;
    await shutdownPersistentRuntimes();
    steerEventSink = null;
    steerRequestTimeoutMs = REQUEST_TIMEOUT_MS;
  },
};
